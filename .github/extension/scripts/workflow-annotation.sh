#!/bin/bash

# Coded GitHub workflow annotations for the AWS preflight actions. Source this
# file, then call:
#
#   annotate <error|warning|notice> <CODE> <title> <message>
#
# It prints "::<level> title=<title>::[<CODE>] <message>", escaping both parts
# so a value read from a variable can't end the command or start another one.

annotation_data() {
    local value="${1//%/%25}"
    value="${value//$'\r'/%0D}"
    printf '%s' "${value//$'\n'/%0A}"
}

annotation_property() {
    local value
    value="$(annotation_data "$1")"
    value="${value//:/%3A}"
    printf '%s' "${value//,/%2C}"
}

annotate() {
    local level="$1" code="$2" title="$3" message="$4"
    printf '::%s title=%s::%s\n' "${level}" \
        "$(annotation_property "${title}")" \
        "$(annotation_data "[${code}] ${message}")"
}
