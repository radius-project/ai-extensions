#!/bin/bash

# The rad commands a caller may run, shared by run-rad-commands and the AWS
# deploy preflight. A command's leading verb must be in this list, so commands
# that do not fit the ephemeral, per-run model (managing or upgrading a control
# plane, switching workspaces, or changing install state) cannot run.

ALLOWED_VERBS="deploy app resource env recipe group credential resource-type version bicep"

is_allowed() {
    local verb="${1%% *}"
    case " ${ALLOWED_VERBS} " in
        *" ${verb} "*) return 0 ;;
        *) return 1 ;;
    esac
}
