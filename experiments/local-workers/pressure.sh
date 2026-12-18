#!/bin/sh
set -eu

test "$(id -u)" = 1000 || exit 11
test "$(cat /sys/fs/cgroup/cpu.max)" = '20000 100000' || exit 12
test "$(cat /sys/fs/cgroup/memory.max)" = 218103808 || exit 13
if test -r /run/secrets/hive-ticket; then
  test "$(cat /run/secrets/hive-ticket)" = fixture-ticket || exit 23
  test "$(wc -l </proc/swaps)" -eq 1 || exit 14
  temporary_mib=9
else
  test "$(cat /sys/fs/cgroup/memory.swap.max)" = 0 || exit 14
  test "$(cat /sys/fs/cgroup/pids.max)" = 512 || exit 15
  temporary_mib=17
fi
test ! -S /var/run/docker.sock || exit 16
awk '$2 == "/" && $4 ~ /(^|,)ro(,|$)/ { locked = 1 } END { exit !locked }' /proc/mounts || exit 17
test ! -w /dev/termination-log && test ! -w /root/hive-termination-log || exit 24

cpu_before=$(awk '$1 == "usage_usec" { print $2 }' /sys/fs/cgroup/cpu.stat)
yes >/dev/null &
child=$!
trap 'kill "$child" 2>/dev/null || true' EXIT
sleep 1
kill "$child"
wait "$child" || true
trap - EXIT
cpu_after=$(awk '$1 == "usage_usec" { print $2 }' /sys/fs/cgroup/cpu.stat)
test "$cpu_after" -gt "$cpu_before" || exit 22

# Keep a single unprivileged builder running through a rebuild and workspace
# exhaustion. Its CPU and RAM are charged to the same worker cgroup.
await_build() {
  for _ in $(seq 1 30); do
    kill -0 "$builder" || return 1
    if grep -Fq "$1" "$2" 2>/dev/null; then return 0; fi
    sleep 0.1
  done
  return 1
}
echo 'const value: number = 42' >/tmp/input.ts
GOMAXPROCS=1 GOMEMLIMIT=48MiB /opt/esbuild --watch=forever /tmp/input.ts \
  --outfile=/hive/output.js --log-level=error </dev/null 2>/tmp/build.log &
builder=$!
trap 'kill "$builder" 2>/dev/null || true' EXIT
await_build 'const value = 42;' /hive/output.js || exit 25
worker_group=$(cat /proc/self/cgroup)
test -n "$worker_group" && test "$(cat "/proc/$builder/cgroup")" = "$worker_group" || exit 26
worker_mounts=$(readlink /proc/self/ns/mnt)
test -n "$worker_mounts" && test "$(readlink "/proc/$builder/ns/mnt")" = "$worker_mounts" || exit 27
echo 'const value: number = 4321' >/tmp/input.ts
await_build 'const value = 4321;' /hive/output.js || exit 28
rm /hive/output.js
dd if=/dev/zero of=/hive/first bs=1M count=8 2>/dev/null || exit 18
if dd if=/dev/zero of=/hive/full bs=1M count=65 2>/dev/null; then exit 19; fi
# Source and diagnostics remain writable when the output filesystem fills.
echo 'const value: number = 78901' >/tmp/input.ts
await_build 'no space left on device' /tmp/build.log || exit 29
kill "$builder"
wait "$builder" || true
trap - EXIT
rm /tmp/build.log /tmp/input.ts
if dd if=/dev/zero of=/tmp/full bs=1M count="$temporary_mib" 2>/dev/null; then exit 20; fi
rm /tmp/full
before=$(cat /sys/fs/cgroup/memory.current)
sh -c 'dd if=/dev/zero of=/tmp/child-cache bs=1M count=8 2>/dev/null'
after=$(cat /sys/fs/cgroup/memory.current)
test "$after" -ge "$((before + 4194304))" && test "$after" -lt 218103808 || exit 21
