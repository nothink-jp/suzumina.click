#!/usr/bin/env bash
# main の deploy-web / deploy-functions の直近の run を「workflow id attempt status」の行で出す。
# terraform.yml の plan（完了待ち）と apply（plan 後にデプロイが無いことの確認）が同じ一覧で判定するために共有する。
# 読めなければ非 0 で終わる（呼び出し側が「実行中」や「中止」に倒す）。
set -euo pipefail

for workflow in deploy-web.yml deploy-functions.yml; do
  gh api "repos/${GITHUB_REPOSITORY}/actions/workflows/${workflow}/runs?branch=main&per_page=20" \
    --jq ".workflow_runs[] | \"${workflow} \(.id) \(.run_attempt) \(.status)\""
done
