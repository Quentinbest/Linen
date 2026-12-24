"""WF6, WF18. Read one GitHub snapshot. Never post, dispatch or grade a PR."""

import json
import os
import subprocess


FIELDS = """
  number state updatedAt baseRefName headRefName headRefOid
  headRepository { nameWithOwner }
  commits(last:1) { nodes { commit { oid statusCheckRollup {
    state contexts(first:100) { pageInfo { hasNextPage } nodes {
      ... on CheckRun { id name status conclusion }
      ... on StatusContext { id context state }
    } }
  } } } }
  reviewThreads(first:100) { pageInfo { hasNextPage } nodes {
    id isResolved isOutdated comments(last:1) { totalCount nodes { id updatedAt } }
  } }
  reviews(first:100) { pageInfo { hasNextPage } nodes { id state updatedAt } }
  comments(first:100) { pageInfo { hasNextPage } nodes { id updatedAt } }
"""


def nodes(connection):
    if connection["pageInfo"]["hasNextPage"]:
        raise ValueError("Partial result")
    return connection["nodes"]


def fetch(branch, number):
    if number:
        selector = 'pullRequest(number:$key)'
        kind, key = 'Int!', number
    else:
        selector = 'pullRequests(first:2, headRefName:$key, orderBy:{field:UPDATED_AT,direction:DESC})'
        kind, key = 'String!', branch
    fields = FIELDS if number else 'nodes { ' + FIELDS + ' }'
    query = ('query($key:' + kind + '){repository(owner:"Quentinbest",name:"Linen"){'
             + selector + '{' + fields + '}}}')
    response = subprocess.run(
        ["gh", "api", "--hostname", "github.com", "graphql", "-f", "query=" + query,
         "-F" if number else "-f", f"key={key}"],
        env=dict(os.environ, GH_PROMPT_DISABLED="1"), check=True, timeout=30,
        capture_output=True,
    )
    payload = json.loads(response.stdout)
    if payload.get("errors"):
        raise ValueError("Incomplete query")
    repo = payload["data"]["repository"]
    if number:
        return repo["pullRequest"]
    matches = repo["pullRequests"]["nodes"]
    if len(matches) > 1:
        raise ValueError("Ambiguous branch")
    return matches[0] if matches else None


def observe(local, number, github):
    if not github or not (number or local["branch"]):
        return {"status": "unknown", "number": number}
    try:
        pr = fetch(local["branch"], number)
        if pr is None and not number:
            return {"status": "no-match", "number": None}
        commit = pr["commits"]["nodes"][0]["commit"]
        rollup = commit["statusCheckRollup"]
        return {
            "status": "observed", "number": pr["number"], "state": pr["state"],
            "repository": pr["headRepository"]["nameWithOwner"],
            "base": pr["baseRefName"], "branch": pr["headRefName"],
            "head": pr["headRefOid"], "commit": commit["oid"],
            "checks": nodes(rollup["contexts"]) if rollup else [],
            "check_state": rollup["state"] if rollup else None,
            "threads": nodes(pr["reviewThreads"]), "reviews": nodes(pr["reviews"]),
            "comments": nodes(pr["comments"]), "updated": pr["updatedAt"],
        }
    except (subprocess.SubprocessError, OSError, ValueError, KeyError, TypeError, IndexError):
        return {"status": "unknown", "number": number}


def differences(local, remote, prior):
    """Reasons to reconstruct or recheck. An empty list never certifies results."""
    reasons = []
    if not prior:
        reasons.append("missing checkpoint")
    else:
        for field, value in local.items():
            if value != prior["local"][field]:
                reasons.append("working set changed" if field == "changes" else field + " changed")
        if remote["status"] != "unknown" and prior["remote"] != remote:
            if prior["remote"]["status"] == "unknown":
                reasons.append("first remote observation")
            else:
                reasons.append("remote changed")
    if not local["branch"] or local["conflicts"]:
        reasons.append("detached HEAD or conflicts")
    if remote["status"] == "unknown":
        reasons.append("GitHub unknown")
    if remote["status"] == "observed":
        if (remote["repository"] != "Quentinbest/Linen" or remote["base"] != "main"
                or remote["branch"] != local["branch"] or remote["head"] != local["head"]
                or remote["commit"] != remote["head"] or remote["state"] != "OPEN"):
            reasons.append("PR conflict or closed")
        if local["changes"]:
            reasons.append("PR excludes local edits")
        if remote["check_state"] != "SUCCESS" or not remote["checks"]:
            reasons.append("inspect individual checks")
        if any(not thread["isResolved"] for thread in remote["threads"]):
            reasons.append("unresolved threads")
    return reasons
