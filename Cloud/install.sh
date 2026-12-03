#!/usr/bin/env bash
set -euo pipefail

usage() {
    printf '%s\n' 'Usage:' \
        '  bash Cloud/install.sh' \
        '  bash Cloud/install.sh prepare <release-directory> <service-user> [previous-runtime-directory]' \
        '  bash Cloud/install.sh service <release-directory> <service-user> <database> [https-origin]' \
        '  DOTS_CLOUD_UNIT defaults to dots-cloud.service.'
    exit 2
}

fail() {
    printf '%s\n' "$1" >&2
    exit 2
}

service_name() {
    local name=${DOTS_CLOUD_UNIT:-dots-cloud.service}
    [[ "$name" =~ ^[a-zA-Z0-9][a-zA-Z0-9._-]*\.service$ ]] || fail 'DOTS_CLOUD_UNIT must be a systemd service filename.'
    printf '%s\n' "$name"
}

check_path() {
    [[ "$1" =~ ^/[a-zA-Z0-9._/-]+$ ]] || fail 'Systemd paths must use letters, digits, dots, slashes or underscores.'
}

copy_release() (
    local source=$1 release=$2 app_user=$3 app_group=$4

    if [[ "$source" = "$release" ]]; then
        return
    fi
    if [[ -e "$release/Cloud" || -L "$release/Cloud" ]]; then
        [[ ! -L "$release/Cloud" && ! -L "$release/package.json" ]] &&
            cmp -s "$source/Cloud/install.sh" "$release/Cloud/install.sh" &&
            cmp -s "$source/package.json" "$release/package.json" ||
            fail 'The directory already contains a different installation. Choose another directory.'
        return
    fi
    if [[ -L "$release/package.json" ]] ||
        { [[ -e "$release/package.json" ]] && ! cmp -s "$source/package.json" "$release/package.json"; }; then
        fail 'The directory already contains another package.json. Choose another directory.'
    fi
    local staging
    staging=$(mktemp -d "$release/.dots-install.XXXXXX")
    trap 'rm -rf -- "$staging"' EXIT

    install -d "$staging/Cloud/runtime"
    tar -C "$source/Cloud" --exclude=node_modules --exclude=package-lock.json -cf - src public |
        tar -C "$staging/Cloud" -xf -
    cp -- "$source/Cloud/"{en.json,install.sh,install-runtime.mjs,package.json} "$staging/Cloud/"
    cp -- "$source/Cloud/runtime/manifest.json" "$staging/Cloud/runtime/"
    chown -hR -- "$app_user:$app_group" "$staging/Cloud"
    install -m 0644 -o "$app_user" -g "$app_group" "$source/package.json" "$source/package-lock.json" "$release/"
    mv -T -- "$staging/Cloud" "$release/Cloud"
)

update_release() (
    local source=$1 release=$2 app_user=$3 unit_name=$4 app_group staging next backup
    local -a contents=(Cloud node_modules package.json package-lock.json)

    app_group=$(id -gn -- "$app_user")
    staging=$(mktemp -d "$release/.dots-update.XXXXXX")
    next="$staging/next"
    backup="$staging/previous"

    cleanup() {
        local result=$?
        if (( result != 0 )) && [[ -e "$backup/Cloud" || -L "$backup/Cloud" ]]; then
            printf 'Cloud update failed. Previous files are in %s. See the systemd journal for startup errors.\n' "$backup" >&2
            return
        fi
        rm -rf -- "$staging"
    }
    trap cleanup EXIT
    trap 'exit 130' INT
    trap 'exit 143' TERM

    chmod 0711 "$staging"
    install -d -m 0700 "$backup"
    install -d -m 0755 -o "$app_user" -g "$app_group" "$next"
    copy_release "$source" "$next" "$app_user" "$app_group"
    bash "$source/Cloud/install.sh" prepare "$next" "$app_user" "$release/Cloud/runtime"
    systemctl stop "$unit_name"
    local name
    for name in "${contents[@]}"; do
        if [[ -e "$release/$name" || -L "$release/$name" ]]; then
            mv -T -- "$release/$name" "$backup/$name"
        fi
        mv -T -- "$next/$name" "$release/$name"
    done
    systemctl start "$unit_name"
    printf 'Updated %s in %s.\n' "$unit_name" "$release"
)

install_interactively() {
    [[ "$(uname -s)" = Linux && "$(uname -m)" = x86_64 ]] || fail 'The Cloud installer requires Linux x86_64.'
    [[ "$EUID" = 0 ]] || fail 'Run the installer as root or through sudo.'
    local source unit_name node_binary directory app_user app_group release original_owner database state lock_fd
    source=$(realpath -e -- "$(dirname -- "$0")/..")
    unit_name=$(service_name)
    node_binary=$(command -v node) || fail 'Install Node.js 24.5 or later.'
    "$node_binary" -e 'const [major, minor] = process.versions.node.split(".").map(Number); process.exitCode = major > 24 || major === 24 && minor >= 5 ? 0 : 1' ||
        fail 'Install Node.js 24.5 or later.'
    command -v systemctl >/dev/null || fail 'Dots Cloud requires systemd.'
    systemctl show --property=Version --value >/dev/null || fail 'Start systemd before installing Dots Cloud.'
    command -v npm >/dev/null || fail 'Install npm before running the installer.'
    test -f "$source/package-lock.json" || fail 'The Dots Cloud release is missing package-lock.json.'
    exec {lock_fd}>"/run/$unit_name.dots-install"
    flock -n "$lock_fd" || fail 'A Cloud installation or update is already running.'

    if [[ -f "/etc/systemd/system/$unit_name" ]]; then
        directory=$(systemctl show --property=WorkingDirectory --value "$unit_name")
        app_user=$(systemctl show --property=User --value "$unit_name")
        [[ "$directory" = /*/Cloud && -f "$directory/install-runtime.mjs" && -n "$app_user" && "$app_user" != root ]] ||
            fail 'The existing systemd unit does not identify a Dots Cloud installation.'
        release=${directory%/Cloud}
        check_path "$release"
        update_release "$source" "$release" "$app_user" "$unit_name"
        return
    fi

    read -r -p 'Installation directory [/opt/dots-cloud]: ' directory || fail 'Installation directory was not provided.'
    release=$(realpath -m -- "${directory:-/opt/dots-cloud}")
    database=$(realpath -m -- "${DOTS_CLOUD_DB:-/var/lib/dots-cloud/cloud.sqlite}")
    state=$(dirname -- "$database")
    check_path "$release"
    check_path "$database"
    if [[ "$state" = "$release" || "$state" = "$release/"* ]]; then
        fail 'Choose a release directory separate from the Cloud data directory.'
    fi

    app_user=dots-cloud
    if [[ -d "$release" ]]; then
        original_owner=$(stat -c '%U' -- "$release")
        if [[ "$original_owner" = root ]]; then
            [[ "$release" = "$source" || -z "$(find "$release" -mindepth 1 -maxdepth 1 -print -quit)" ]] ||
                fail 'Choose a new directory or a site directory owned by its service user.'
        else
            app_user=$original_owner
        fi
    fi
    if [[ -e "$state" && "$(stat -c '%U' -- "$state")" != "$app_user" ]]; then
        fail 'The existing Cloud data directory belongs to another user.'
    fi
    if ! id "$app_user" >/dev/null 2>&1; then
        useradd --system --no-create-home --home-dir "$state" --shell "$(command -v nologin)" "$app_user"
    fi
    app_group=$(id -gn -- "$app_user")
    if [[ ! -d "$release" ]]; then
        install -d -o "$app_user" -g "$app_group" "$release"
    elif [[ "$original_owner" = root ]]; then
        chown -- "$app_user:$app_group" "$release"
        if [[ "$source" = "$release" ]]; then
            chown -hR -- "$app_user:$app_group" "$release/Cloud"
            chown -- "$app_user:$app_group" "$release/package.json"
        fi
    fi
    runuser -u "$app_user" -- test -w "$release" || fail 'The service user cannot write to the installation directory.'
    copy_release "$source" "$release" "$app_user" "$app_group"
    if [[ ! -d "$state" ]]; then
        install -d -m 0700 -o "$app_user" -g "$app_group" "$state"
    fi
    bash "$source/Cloud/install.sh" prepare "$release" "$app_user"
    bash "$source/Cloud/install.sh" service "$release" "$app_user" "$database"
    systemctl enable --now "$unit_name"
    printf '%s\n' 'Dots Cloud is running at 127.0.0.1:3291.' \
        'Point your HTTPS site at that address and open /panel with the setup code above.'
}

if [[ "$#" = 0 ]]; then
    install_interactively
    exit
fi

[ "$#" -ge 3 ] || usage
[ "$#" -le 5 ] || usage
mode=$1
release=$(realpath -e -- "$2")
app_user=$(id -un -- "$3")
app_group=$(id -gn -- "$app_user")
node_binary=$(realpath -e -- "$(command -v node)")
option=${4:-}
cd "$release"
test -f Cloud/src/main.cjs
test -f package.json

case "$mode" in
    prepare)
        [ "$#" -le 4 ] || usage
        if [[ "$option" = --with-stream ]]; then
            option=''
        fi
        if [[ -n "$option" && "$option" != /*/Cloud/runtime ]]; then
            usage
        fi
        runuser -u "$app_user" -- npm ci --workspace Cloud --omit=dev --ignore-scripts --no-audit --no-fund
        ffmpeg=$(runuser -u "$app_user" -- "$node_binary" -p 'require("ffmpeg-static")')
        if [ ! -x "$ffmpeg" ]; then
            runuser -u "$app_user" -- npm rebuild ffmpeg-static --ignore-scripts=false
            test -x "$ffmpeg"
        fi
        runuser -u "$app_user" -- "$ffmpeg" -version >/dev/null
        runuser -u "$app_user" -- "$node_binary" --use-env-proxy Cloud/install-runtime.mjs "$option"
        ;;
    service)
        [ -n "$option" ] || usage
        unit_name=$(service_name)
        database=$(realpath -m -- "$option")
        for value in "$release" "$node_binary" "$database"; do
            check_path "$value"
        done
        if [[ "$database" = "$release/"* ]]; then
            printf '%s\n' 'Put the Cloud database in a private directory outside the release.' >&2
            exit 2
        fi
        test -d node_modules
        if [ ! -e "$database" ]; then
            printf '%s\n' 'Cloud setup code:'
            runuser -u "$app_user" -- "$node_binary" Cloud/src/main.cjs setup-code "$database" "${5:-}"
        fi
        test -f "$database"
        test "$(stat -c '%a:%U' "$database")" = "600:$app_user"
        unit=$(mktemp "/etc/systemd/system/.$unit_name.XXXXXX")
        trap 'rm -f -- "$unit"' EXIT
        cat > "$unit" <<UNIT
[Unit]
Description=Dots Cloud
After=network.target

[Service]
Type=notify
NotifyAccess=all
User=$app_user
Group=$app_group
WorkingDirectory=$release/Cloud
ExecStart=$node_binary $release/Cloud/src/main.cjs start $database
Restart=on-failure
RestartSec=3
TimeoutStopSec=130
UMask=0077
NoNewPrivileges=true

[Install]
WantedBy=multi-user.target
UNIT
        chmod 644 "$unit"
        mv -fT -- "$unit" "/etc/systemd/system/$unit_name"
        systemctl daemon-reload
        printf 'Installed %s\n' "$unit_name"
        ;;
    *)
        usage
        ;;
esac
