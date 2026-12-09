#!/usr/bin/env bash
set -Eeuo pipefail

DOMAIN="${1:-www.elr.kh.edu.tw}"
TMP_DIR="$(mktemp -d)"
trap 'rm -rf -- "$TMP_DIR"' EXIT

fetch() {
  local id="$1"
  curl --fail --silent --show-error \
    -D "$TMP_DIR/h-${id}.txt" \
    -o "$TMP_DIR/b-${id}.html" \
    "https://${DOMAIN}/"
}

nonce_header() {
  grep -i '^content-security-policy:' "$1" \
    | sed -n "s/.*'nonce-\([^']*\)'.*/\1/p" \
    | head -n 1
}

nonce_html() {
  grep -oE '<meta name="csp-nonce" content="[^"]+"' "$1" \
    | sed 's/.*content="\([^"]*\)"/\1/' \
    | head -n 1
}

fetch one
fetch two

h1="$(nonce_header "$TMP_DIR/h-one.txt")"
h2="$(nonce_header "$TMP_DIR/h-two.txt")"
b1="$(nonce_html "$TMP_DIR/b-one.html")"
b2="$(nonce_html "$TMP_DIR/b-two.html")"
csp="$(grep -i '^content-security-policy:' "$TMP_DIR/h-one.txt" | head -n 1)"

[[ -n "$h1" && "$h1" == "$b1" ]] || { echo "FAIL: 第一次 nonce 不一致"; exit 1; }
[[ -n "$h2" && "$h2" == "$b2" ]] || { echo "FAIL: 第二次 nonce 不一致"; exit 1; }
[[ "$h1" != "$h2" ]] || { echo "FAIL: nonce 被重複使用"; exit 1; }
echo "$csp" | grep -qi 'style-src-elem' || { echo "FAIL: 缺少 style-src-elem"; exit 1; }
echo "$csp" | grep -qi "style-src-attr 'unsafe-inline'" || { echo "FAIL: 缺少 style-src-attr 相容設定"; exit 1; }
grep -q 'data-csp-nonce-bootstrap' "$TMP_DIR/b-one.html" || { echo "FAIL: 缺少 style bootstrap"; exit 1; }
grep -qi '^cache-control:.*no-store' "$TMP_DIR/h-one.txt" || { echo "FAIL: HTML 缺少 no-store"; exit 1; }

echo "PASS: nonce、CSP elem/attr、bootstrap、no-store 均正確"
