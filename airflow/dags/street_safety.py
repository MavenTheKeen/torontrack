"""Daily load of traffic cameras, serious collisions, neighbourhood crime rates and the street
intersections used to place fire incidents."""

import subprocess
from datetime import UTC, datetime, timedelta

from airflow.sdk import DAG, task

APP = "/opt/app-venv/bin/transit"

with DAG(
    dag_id="street_safety",
    description="Load traffic cameras, KSI collisions, neighbourhood crime rates and intersections",
    start_date=datetime(2026, 12, 7, tzinfo=UTC),
    schedule="30 11 * * *",  # 06:30 Toronto time (EST).
    catchup=False,
    max_active_runs=1,
    is_paused_upon_creation=True,
    default_args={
        "retries": 2,
        "retry_delay": timedelta(minutes=10),
        "execution_timeout": timedelta(minutes=25),
    },
    tags=["toronto", "streets"],
) as dag:

    @task
    def cameras() -> None:
        subprocess.run([APP, "cameras-refresh"], check=True, timeout=600)

    @task
    def collisions() -> None:
        subprocess.run([APP, "collisions-refresh"], check=True, timeout=600)

    @task
    def safety() -> None:
        subprocess.run([APP, "safety-refresh"], check=True, timeout=600)

    @task
    def intersections() -> None:
        subprocess.run([APP, "intersections-refresh"], check=True, timeout=600)

    cameras() >> collisions() >> safety() >> intersections()
