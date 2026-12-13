#!/bin/bash
# Called by the GitHub runner's Docker command manager.
set -euo pipefail

real=${HIVE_REAL_DOCKER:-/usr/bin/docker}
if [[ ${1:-} == job-start ]]; then
    owner=$(cat /proc/sys/kernel/random/uuid)
    temporary=$(mktemp "${HIVE_JOB_STATE}.XXXXXX")
    printf '%s %s %s %s %s %s\n' "$owner" "$GITHUB_REPOSITORY" "$GITHUB_RUN_ID" \
        "$GITHUB_RUN_ATTEMPT" "$GITHUB_JOB" "$RUNNER_NAME" > "$temporary"
    chmod 0644 "$temporary"
    mv -f "$temporary" "$HIVE_JOB_STATE"
    exit
fi
if [[ ${0##*/} != docker ]]; then
    # GitHub executes the same file directly as its job-start hook.
    exec "$0" job-start
fi

if [[ ! -r ${HIVE_JOB_STATE:-/dev/null} ]]; then
    exec "$real" "$@"
fi
read -r owner repository run attempt job runner < "$HIVE_JOB_STATE"
[[ $owner =~ ^[0-9a-f-]{36}$ && $repository =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ &&
   $run =~ ^[0-9]+$ && $attempt =~ ^[0-9]+$ && $job =~ ^[A-Za-z0-9_-]+$ &&
   $runner =~ ^[A-Za-z0-9_.-]+$ ]] || exit 1
labels=(
    --label "hive-runners.net/owner=$owner"
    --label "hive-runners.net/job-state=$HIVE_JOB_STATE"
    --label "hive-runners.net/repository=$repository"
    --label "hive-runners.net/run=$run"
    --label "hive-runners.net/attempt=$attempt"
    --label "hive-runners.net/job=$job"
    --label "hive-runners.net/runner=$runner"
)
# Match the pinned runner's DockerCommandManager, leaving workflow shell commands
# and arguments passed to a container's entrypoint intact.
runner_label='^[0-9a-f]{6}$'
if [[ ${1:-} == network && ${2:-} == create && ${3:-} == --label && ${4:-} =~ $runner_label ]]; then
    exec "$real" network create "${labels[@]}" "${@:3}"
fi
if [[ ( ${1:-} != create && ${1:-} != run ) || ${2:-} != --name ||
      ${4:-} != --label || ! ${5:-} =~ $runner_label ]]; then
    exec "$real" "$@"
fi
operation=$1
shift
args=()
mounts=()
watermark=false
while (($#)); do
    if [[ $1 == -e && ${2:-} == GITHUB_ACTIONS=true ]]; then
        watermark=true
        args+=("$1" "$2")
        shift 2
        if [[ -n ${HIVE_CGROUP_PARENT:-} ]]; then
            args+=(--cgroup-parent "$HIVE_CGROUP_PARENT")
        fi
        continue
    fi
    if ! $watermark; then
        case "$1" in
            -v|--volume|--mount) mounts+=("${2:-}") ;;
            --volume=*|--mount=*) mounts+=("${1#*=}") ;;
        esac
        args+=("$1")
        shift
        continue
    fi
    case "$1" in
        -v)
            mount=${2:?Missing Docker volume}
            if [[ $mount == /* && ( $mount != *:* || $mount == *:ro && ${mount%:ro} != *:* ) ]]; then
                volume=$("$real" volume create "${labels[@]}")
                mount="$volume:$mount"
            fi
            args+=("$1" "$mount")
            mounts+=("$mount")
            shift 2
            ;;
        -e|--entrypoint|--network)
            args+=("$1" "${2:?Missing Docker option value}")
            shift 2
            ;;
        *)
            # DockerCommandManager emits the image after the known flags.
            break
            ;;
    esac
done
if ! $watermark; then
    printf 'Missing GitHub Actions Docker command watermark\n' >&2
    exit 2
fi
# Image-declared anonymous volumes otherwise bypass the explicit -v options.
# shellcheck disable=SC2016 # Docker expands Go-template variables.
if [[ -n ${1:-} ]] && image_volumes=$("$real" image inspect --format \
    '{{range $path, $_ := .Config.Volumes}}{{println $path}}{{end}}' "$1" 2>/dev/null); then
    while IFS= read -r path; do
        [[ $path == /* ]] || continue
        covered=false
        for mount in "${mounts[@]}"; do
            case "$mount" in
                *":$path"|*":$path:"*|"$path"|"$path:ro"|*",$path,"*)
                    covered=true ;;
            esac
            if [[ ",$mount," == *",target=$path,"* || ",$mount," == *",dst=$path,"* ||
                  ",$mount," == *",destination=$path,"* ]]; then
                covered=true
            fi
        done
        if ! $covered; then
            volume=$("$real" volume create "${labels[@]}")
            args+=(-v "$volume:$path")
        fi
    done <<< "$image_volumes"
fi
exec "$real" "$operation" "${labels[@]}" "${args[@]}" "$@"
