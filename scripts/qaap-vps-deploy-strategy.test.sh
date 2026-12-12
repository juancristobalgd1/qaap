#!/usr/bin/env bash
set -euo pipefail

REPO_DIR="$(cd "$(dirname "$0")/.." && pwd)"
# shellcheck source=scripts/qaap-vps-deploy-strategy.sh
source "$REPO_DIR/scripts/qaap-vps-deploy-strategy.sh"

test_root="$(mktemp -d -t qaap-deploy-strategy-test.XXXXXXXX)"
cleanup() {
    case "$test_root" in
        *qaap-deploy-strategy-test.*) rm -rf -- "$test_root" ;;
        *) echo "refusing to clean unexpected path: $test_root" >&2; exit 1 ;;
    esac
}
trap cleanup EXIT

unset QAAP_DEPLOY_STRATEGY
qaap_vps_validate_deploy_strategy
QAAP_DEPLOY_STRATEGY=serial qaap_vps_validate_deploy_strategy

if QAAP_DEPLOY_STRATEGY=canary qaap_vps_validate_deploy_strategy >"$test_root/invalid.out" 2>&1; then
    echo 'unsupported strategy unexpectedly passed' >&2
    exit 1
fi
grep -Fq 'unsupported QAAP_DEPLOY_STRATEGY: canary' "$test_root/invalid.out"

cat > "$test_root/docker" <<EOF
#!/usr/bin/env bash
touch "$test_root/docker-was-called"
exit 99
EOF
chmod +x "$test_root/docker"
before_head="$(git -C "$REPO_DIR" rev-parse HEAD)"
before_branch="$(git -C "$REPO_DIR" branch --show-current)"
before_tracked_diff="$(git -C "$REPO_DIR" diff --binary | shasum -a 256)"

if QAAP_DEPLOY_STRATEGY=blue-green PATH="$test_root:$PATH" \
    "$REPO_DIR/scripts/qaap-vps-update.sh" >"$test_root/blue-green.out" 2>&1; then
    echo 'blue-green unexpectedly passed the deploy gate' >&2
    exit 1
fi
grep -Fq 'QAAP_DEPLOY_STRATEGY=blue-green is blocked' "$test_root/blue-green.out"
grep -Fq 'See doc/qaap-blue-green-readiness.md' "$test_root/blue-green.out"
if [[ -e "$test_root/docker-was-called" ]]; then
    echo 'Docker was called before the blue-green gate rejected the deploy' >&2
    exit 1
fi
[[ "$(git -C "$REPO_DIR" rev-parse HEAD)" == "$before_head" ]]
[[ "$(git -C "$REPO_DIR" branch --show-current)" == "$before_branch" ]]
[[ "$(git -C "$REPO_DIR" diff --binary | shasum -a 256)" == "$before_tracked_diff" ]]

echo 'qaap-vps-deploy-strategy tests passed'
