#!/bin/bash
set -euo pipefail

root=$(mktemp -d)
mode=${1:---systemd}
case "$mode" in
    --docker-only|--systemd) ;;
    *) exit 2 ;;
esac
name="hive-smoke-$$"
slice="system-${name//-/}.slice"
group="/sys/fs/cgroup/system.slice/$slice"
launcher="$name-listener.service"
image=postgres:17-alpine@sha256:69bacad2d537e24ac7f3e54cf875c3f0c2e8a985a40db3f63d27ab777748cd67

cleanup() {
    docker rm --force "$name-db" "$name-job" >/dev/null 2>&1 || true
    docker network rm "$name" >/dev/null 2>&1 || true
    if [[ -r $root/job ]]; then
        read -r owner _ < "$root/job"
        docker volume ls --quiet --filter "label=hive-runners.net/owner=$owner" |
            xargs -r docker volume rm || true
    fi
    if [[ $mode == --systemd ]]; then
        if [[ -v invocation ]]; then sudo systemctl stop "$launcher" || true; fi
        sudo systemctl stop "$slice" || true
        sudo rm -f -- "/etc/systemd/system/$slice" "/run/hive-runners/$slice" "/run/hive-runners/${slice%.slice}.json"
        sudo systemctl daemon-reload
    fi
    rm -rf -- "$root"
}
trap cleanup EXIT

docker pull "$image"

budget() {
    sudo env "HIVE_BUDGET={\"slice\":\"$slice\",\"properties\":{\"MemoryHigh\":\"$1\",\"MemoryMax\":\"384M\",\"MemorySwapMax\":\"0\",\"CPUQuota\":\"100%\",\"CPUWeight\":\"20\",\"IOWeight\":\"20\"},\"runnerSlice\":\"\",\"runnerProperties\":{}}" \
        python3 src/assets/ansible/host-budget.py
}

assert_activity() {
    node --input-type=module - "$slice" "$1" <<'JS'
import { strict as assert } from 'node:assert';
import { readFile as read } from 'node:fs/promises';
import { cgroupMemory } from './src/local/cgroup.js';
const [, , slice, expected] = process.argv;
const reading = await cgroupMemory({ slice, jobSlice: slice }, { read });
assert.equal(reading.activeJobs, Number(expected));
console.log(`Job slice populated=${reading.activeJobs} memory=${reading.used}/${reading.total}`);
JS
}

if [[ $mode == --systemd ]]; then
    test "$(docker info --format '{{.CgroupDriver}} {{.CgroupVersion}}')" = 'systemd 2'
    test "$(budget 256M)" = changed
    test -z "$(budget 256M)"
    test "$(cat "$group/memory.high")" = 268435456
    test "$(cat "$group/memory.max")" = 402653184
    test "$(cat "$group/memory.swap.max")" = 0
    test "$(cat "$group/cpu.weight")" = 20
    grep -Fx 'default 20' "$group/io.weight"
    assert_activity 0
    sudo systemd-run --quiet --unit="$launcher" --slice="$slice" /usr/bin/sleep 120
    invocation=$(systemctl show --value --property InvocationID "$launcher")
    assert_activity 1
    export HIVE_CGROUP_PARENT="$slice"
fi

cp src/assets/ansible/host-docker.sh "$root/docker"
chmod +x "$root/docker"
export HIVE_JOB_STATE="$root/job"
export GITHUB_REPOSITORY=fixtures/private-ci GITHUB_RUN_ID=1 GITHUB_RUN_ATTEMPT=1 GITHUB_JOB=postgres RUNNER_NAME=ci-smoke
"$root/docker" job-start
"$root/docker" network create --label abcdef "$name" >/dev/null
"$root/docker" create --name "$name-db" --label abcdef --network "$name" --network-alias postgres \
    --memory=128m --cpus=0.5 -e POSTGRES_PASSWORD=fixture -e GITHUB_ACTIONS=true "$image" >/dev/null
"$root/docker" create --name "$name-job" --label abcdef --network "$name" --memory=64m --cpus=0.25 \
    --ipc=host -e GITHUB_ACTIONS=true --entrypoint sleep "$image" 120 >/dev/null
docker start "$name-db" "$name-job" >/dev/null
for attempt in {1..30}; do
    if docker exec "$name-db" pg_isready -h 127.0.0.1 -U postgres >/dev/null 2>&1; then
        break
    fi
    if [[ $attempt == 30 ]]; then docker logs "$name-db"; exit 1; fi
    sleep 1
done
snapshot() {
    docker inspect --format '{{.State.Pid}} {{.State.StartedAt}}' "$name-db" "$name-job"
}
running=$(snapshot)
for container in "$name-db" "$name-job"; do
    if [[ $mode == --systemd ]]; then
        pid=$(docker inspect --format '{{.State.Pid}}' "$container")
        grep -F "0::/system.slice/$slice/docker-" "/proc/$pid/cgroup"
        test "$(docker inspect --format '{{.HostConfig.CgroupParent}}' "$container")" = "$slice"
    fi
    test "$(docker inspect --format '{{index .Config.Labels "hive-runners.net/job"}}' "$container")" = postgres
done
if [[ $mode == --systemd ]]; then
    test "$(budget 320M)" = changed
    test "$(cat "$group/memory.high")" = 335544320
    test "$(snapshot)" = "$running"
    test "$(systemctl show --value --property InvocationID "$launcher")" = "$invocation"
fi
test "$(docker exec -e PGPASSWORD=fixture "$name-job" psql -h postgres -U postgres -Atc 'SELECT 42')" = 42
printf 'Job container queried the managed PostgreSQL service successfully.\n'
if [[ $mode == --systemd ]]; then
    sudo systemctl stop "$launcher"
    unset invocation
    assert_activity 1
    docker rm --force "$name-db" "$name-job" >/dev/null
    assert_activity 0
fi
