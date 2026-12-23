#!/usr/bin/env bash
# Posts the "analysis failed" comment of the Action (issue #282) when the install failed, so the release tarball and
# its dist/action.js are not there. It needs only bash, curl and node (which action.yml sets up before anything else).
# It builds the same text as buildFailureComment in src/comment.ts (a test keeps the two equal), updates the earlier
# CodePlumb comment in place when there is one, and otherwise creates it. When no comment can be posted (a pull request
# from a fork, a refused token, no network) the text goes to the job summary. It always exits 0: it is the fail-open path.
#
# With CODEPLUMB_POST=check (the gate step of mode check or both, V3T-29) it posts no comment: it creates a completed
# `neutral` check run named CodePlumb on CODEPLUMB_HEAD_SHA whose summary holds the reason in a code span, and writes
# gate-conclusion=neutral and check-run-url to GITHUB_OUTPUT. When no run can be made the text goes to the job summary.
#
# With CODEPLUMB_POST=landing (the landing order step of landing-order: block, issue #433) it makes the check run named
# `CodePlumb landing order` on CODEPLUMB_HEAD_SHA `neutral`, so that a required check does not stay pending: it updates
# the newest one, or creates one. The caller has already warned.
#
# Environment: CODEPLUMB_FAILURE (why), CODEPLUMB_POST (empty, check or landing), CODEPLUMB_HEAD_SHA (check and landing), CODEPLUMB_TOKEN, GITHUB_REPOSITORY, CODEPLUMB_PR (pull request number, empty when the
# run is not for a pull request), CODEPLUMB_FORK ("true" for a pull request from a fork), GITHUB_API_URL (default
# https://api.github.com), GITHUB_STEP_SUMMARY and GITHUB_OUTPUT when set.
set -u

marker='<!-- codeplumb:pr-comment -->'
# One bounded line: only plain characters survive, so the text needs no JSON or Markdown escaping.
reason=$(printf '%s' "${CODEPLUMB_FAILURE:-the install failed}" | tr -c 'A-Za-z0-9 ._:,;()/=@+-' ' ' | tr -s ' ' | cut -c1-200)
reason=${reason# }
reason=${reason% }
[ -n "$reason" ] || reason='-'
body=$(printf '%s\n## CodePlumb: the analysis failed\n\nCodePlumb could not analyze this pull request: `%s`\n\n<sub>The pull request itself is not affected. The job log of the CodePlumb step has the details.</sub>\n' "$marker" "$reason")
body="$body"$'\n'

finish() {
  # $1 is created, updated or summary; $2 the comment's link
  if [ -n "${GITHUB_OUTPUT:-}" ]; then printf 'comment=%s\ncomment-url=%s\n' "$1" "$2" >> "$GITHUB_OUTPUT"; fi
  echo "codeplumb-action: $1"
  exit 0
}
summary() {
  echo "::notice title=CodePlumb::No comment posted ($1). The failure notice is in the job summary."
  if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then printf '%s\n' "$body" >> "$GITHUB_STEP_SUMMARY"; fi
  finish summary ""
}

if [ "${CODEPLUMB_POST:-}" = "landing" ]; then
  none() { echo "::notice title=CodePlumb::No landing order check written ($1)."; exit 0; }
  if [ -z "${CODEPLUMB_TOKEN:-}" ] || [ -z "${GITHUB_REPOSITORY:-}" ]; then none "no github-token or repository"; fi
  case "${CODEPLUMB_HEAD_SHA:-}" in
    *[!0-9a-fA-F]*|"") none "the head is not a commit hash" ;;
  esac
  [ "${#CODEPLUMB_HEAD_SHA}" -eq 40 ] || none "the head is not a commit hash"
  api=${GITHUB_API_URL:-https://api.github.com}
  api=${api%/}
  send() { # method url [data]: prints the response body, then the status code on its own line
    local method=$1 url=$2
    shift 2
    printf 'Authorization: Bearer %s\n' "$CODEPLUMB_TOKEN" | curl -sS --max-time 15 -X "$method" -H @- -H "Accept: application/vnd.github+json" \
      -H "X-GitHub-Api-Version: 2022-11-28" -H "User-Agent: codeplumb-action" "$@" -w '\n%{http_code}' "$url" 2>/dev/null
  }
  fields='"status":"completed","conclusion":"neutral","output":{"title":"Could not check the landing order","summary":"This run could not check. This does not block merging."}'
  res=$(send GET "$api/repos/$GITHUB_REPOSITORY/commits/$CODEPLUMB_HEAD_SHA/check-runs?check_name=CodePlumb%20landing%20order&per_page=100") || none "the GitHub API could not be reached"
  id=$(printf '%s' "${res%$'\n'*}" | node -e '
    let s = ""; process.stdin.on("data", (c) => { s += c; }).on("end", () => {
      const ids = (JSON.parse(s).check_runs ?? []).map((r) => r.id).filter(Number.isSafeInteger);
      if (ids.length > 0) console.log(Math.max(...ids));
    });' 2>/dev/null) || id=""
  if [ -n "$id" ]; then
    res=$(send PATCH "$api/repos/$GITHUB_REPOSITORY/check-runs/$id" -H "Content-Type: application/json" --data "{$fields}") || res=000
    case "${res##*$'\n'}" in 2??) exit 0 ;; esac
  fi
  res=$(send POST "$api/repos/$GITHUB_REPOSITORY/check-runs" -H "Content-Type: application/json" \
    --data "{\"name\":\"CodePlumb landing order\",\"head_sha\":\"$CODEPLUMB_HEAD_SHA\",$fields}") || none "the GitHub API could not be reached"
  case "${res##*$'\n'}" in
    2??) exit 0 ;;
    403) none "HTTP 403; add \"checks: write\" to the job's permissions" ;;
    *) none "HTTP ${res##*$'\n'}" ;;
  esac
fi

echo "::warning title=CodePlumb::The analysis failed: $reason"

if [ "${CODEPLUMB_POST:-}" = "check" ]; then
  # The check run of mode check or both: the gate could not run, so the run is neutral (a CodePlumb error never fails a job).
  title='CodePlumb could not check this pull request'
  summary_text=$(printf '## CodePlumb: 0 blocking, 0 warnings\n\nCodePlumb could not check this pull request: `%s`\n\nThe pull request itself is not affected.\n' "$reason")
  check_finish() { # $1 the run's link, empty when none was made
    if [ -n "${GITHUB_OUTPUT:-}" ]; then printf 'gate-conclusion=neutral\ncheck-run-url=%s\n' "$1" >> "$GITHUB_OUTPUT"; fi
    echo "codeplumb-action: neutral"
    exit 0
  }
  check_summary() {
    echo "::notice title=CodePlumb::No check run created ($1). The failure notice is in the job summary."
    if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then printf '%s\n' "$summary_text" >> "$GITHUB_STEP_SUMMARY"; fi
    check_finish ""
  }
  if [ -z "${CODEPLUMB_PR:-}" ]; then check_summary "this run is not for a pull request"; fi
  if [ "${CODEPLUMB_FORK:-}" = "true" ]; then check_summary "pull request from a fork: its token cannot create check runs"; fi
  if [ -z "${CODEPLUMB_TOKEN:-}" ] || [ -z "${GITHUB_REPOSITORY:-}" ]; then check_summary "no github-token or repository to create a check run with"; fi
  case "${CODEPLUMB_HEAD_SHA:-}" in
    *[!0-9a-fA-F]*|"") check_summary "the head is not a commit hash" ;;
  esac
  [ "${#CODEPLUMB_HEAD_SHA}" -eq 40 ] || check_summary "the head is not a commit hash"
  api=${GITHUB_API_URL:-https://api.github.com}
  api=${api%/}
  summary_json=$(printf '%s' "$summary_text" | awk 'BEGIN { ORS = "\\n" } { print }')
  payload=$(printf '{"name":"CodePlumb","head_sha":"%s","status":"completed","conclusion":"neutral","output":{"title":"%s","summary":"%s"}}' "$CODEPLUMB_HEAD_SHA" "$title" "$summary_json")
  # The token goes to curl on stdin (-H @-), never as an argument that `ps` would show.
  res=$(printf 'Authorization: Bearer %s\n' "$CODEPLUMB_TOKEN" | curl -sS --max-time 30 -X POST -H @- -H "Accept: application/vnd.github+json" \
    -H "X-GitHub-Api-Version: 2022-11-28" -H "User-Agent: codeplumb-action" -H "Content-Type: application/json" \
    --data "$payload" -w '\n%{http_code}' "$api/repos/$GITHUB_REPOSITORY/check-runs" 2>/dev/null) || check_summary "the GitHub API could not be reached"
  code=${res##*$'\n'}
  data=${res%$'\n'*}
  case "$code" in 2??) ;; *) check_summary "the token cannot create check runs (HTTP $code)" ;; esac
  link=$(printf '%s' "$data" | sed -n 's/.*"html_url":"\(https\{0,1\}:\/\/[^"]*\)".*/\1/p' | head -n 1)
  check_finish "$link"
fi

api=${GITHUB_API_URL:-https://api.github.com}
api=${api%/}
call() { # method url [data]: prints the response body, then the status code on its own line
  local method=$1 url=$2
  shift 2
  # The token goes to curl on stdin (-H @-), never as an argument that `ps` would show.
  printf 'Authorization: Bearer %s\n' "$CODEPLUMB_TOKEN" | curl -sS --max-time 30 -X "$method" -H @- -H "Accept: application/vnd.github+json" \
    -H "X-GitHub-Api-Version: 2022-11-28" -H "User-Agent: codeplumb-action" "$@" -w '\n%{http_code}' "$url" 2>/dev/null
}

if [ -z "${CODEPLUMB_PR:-}" ]; then summary "this run is not for a pull request"; fi
if [ "${CODEPLUMB_FORK:-}" = "true" ]; then summary "pull request from a fork: its token cannot comment"; fi
if [ -z "${CODEPLUMB_TOKEN:-}" ] || [ -z "${GITHUB_REPOSITORY:-}" ]; then summary "no github-token or repository to comment with"; fi

json=$(printf '{"body":"%s"}' "$(printf '%s' "$body" | awk 'BEGIN { ORS = "\\n" } { print }')")
# The first comment whose body starts with the marker, over at most 50 pages of 100.
id=""
page=1
while [ "$page" -le 50 ]; do
  res=$(call GET "$api/repos/$GITHUB_REPOSITORY/issues/$CODEPLUMB_PR/comments?per_page=100&page=$page") || summary "the GitHub API could not be reached"
  code=${res##*$'\n'}
  data=${res%$'\n'*}
  case "$code" in 2??) ;; *) summary "the token cannot comment (HTTP $code)" ;; esac
  found=$(printf '%s' "$data" | CODEPLUMB_MARKER="$marker" node -e '
    let s = ""; process.stdin.on("data", (c) => { s += c; }).on("end", () => {
      const list = JSON.parse(s);
      const hit = list.find((c) => typeof c.body === "string" && c.body.startsWith(process.env.CODEPLUMB_MARKER));
      console.log(JSON.stringify({ id: hit ? hit.id : "", last: list.length === 0 }));
    });' 2>/dev/null) || summary "the comment list could not be read"
  id=$(printf '%s' "$found" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
  if [ -n "$id" ] || printf '%s' "$found" | grep -q '"last":true'; then break; fi
  page=$((page + 1))
done

post() { # method url
  res=$(call "$1" "$2" -H "Content-Type: application/json" --data "$json") || return 1
  code=${res##*$'\n'}
  data=${res%$'\n'*}
  case "$code" in 2??) ;; *) return 1 ;; esac
  link=$(printf '%s' "$data" | sed -n 's/.*"html_url":"\([^"]*\)".*/\1/p' | head -n 1)
  return 0
}

link=""
if [ -n "$id" ] && post PATCH "$api/repos/$GITHUB_REPOSITORY/issues/comments/$id"; then finish updated "$link"; fi
if post POST "$api/repos/$GITHUB_REPOSITORY/issues/$CODEPLUMB_PR/comments"; then finish created "$link"; fi
summary "the token cannot comment"
